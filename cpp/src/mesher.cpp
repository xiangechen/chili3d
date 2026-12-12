// Part of the Chili3d Project, under the LGPL-3.0 License.
// See LICENSE-chili-wasm.text file in the project root for full license information.

#include <emscripten/bind.h>
#include <emscripten/val.h>

#include <algorithm>

#include <BRepAdaptor_Curve.hxx>
#include <BRepBndLib.hxx>
#include <BRepLib_ToolTriangulatedShape.hxx>
#include <BRepMesh_IncrementalMesh.hxx>
#include <BRepTools.hxx>
#include <BRep_Tool.hxx>
#include <GCPnts_TangentialDeflection.hxx>
#include <Poly_Triangulation.hxx>
#include <Standard_Handle.hxx>
#include <TopExp.hxx>
#include <TopExp_Explorer.hxx>
#include <TopLoc_Location.hxx>
#include <TopoDS.hxx>
#include <TopoDS_Edge.hxx>
#include <TopoDS_Face.hxx>
#include <TopoDS_Shape.hxx>
#include <UnitsMethods.hxx>
#include <gp_Dir.hxx>
#include <gp_Pnt.hxx>
#include <gp_Vec.hxx>

#include "shared.hpp"
#include "utils.hpp"

using namespace emscripten;
using namespace std;

/**
 * The angular chord tolerance (radians), 28.6°. The linear deflection the caller passes bounds the
 * sagitta and is what a user reads as "quality"; this angle only stops an almost-flat region from
 * being tessellated as finely as a tight fillet. At 0.2 rad a 33 MB STEP assembly (13.4k faces)
 * tessellated to 2.18 M triangles in 24.8 s; at 0.5 rad, 1.08 M in 16.5 s, with the two frames
 * indistinguishable at the part's own scale. 0.5 rad is also the FreeCAD default (28.5°).
 */
const double ANGLE_DEFLECTION = 0.5;

void addPointToPosition(const gp_Pnt& pnt, std::optional<gp_Pnt>& prePnt, std::vector<float>& position)
{
    if (prePnt.has_value()) {
        auto pre = prePnt.value();
        position.push_back(pre.X());
        position.push_back(pre.Y());
        position.push_back(pre.Z());

        position.push_back(pnt.X());
        position.push_back(pnt.Y());
        position.push_back(pnt.Z());
    }
    prePnt = pnt;
}

void pointByGCTangential(const TopoDS_Edge& edge, double lineDeflection, std::vector<float>& position)
{
    // BRepAdaptor_Curve raises on an edge with neither a 3D curve nor a pcurve.
    if (!BRep_Tool::IsGeometric(edge)) {
        return;
    }
    BRepAdaptor_Curve curve(edge);
    GCPnts_TangentialDeflection pnts(curve, ANGLE_DEFLECTION, lineDeflection);

    std::optional<gp_Pnt> prePnt = std::nullopt;
    for (int i = 0; i < pnts.NbPoints(); i++) {
        addPointToPosition(pnts.Value(i + 1), prePnt, position);
    }
}

struct EdgeMeshData {
    NumberArray position;
    /// @brief start1,count1,start2,count2...
    NumberArray group;
    EdgeArray edges;
};

struct FaceMeshData {
    NumberArray position;
    NumberArray normal;
    NumberArray uv;
    NumberArray index;
    /// @brief start1,count1,start2,count2...
    NumberArray group;
    FaceArray faces;
};

struct MeshData {
    EdgeMeshData edgeMeshData;
    FaceMeshData faceMeshData;
};

class EdgeMesher {
public:
    double lineDeflection;
    std::vector<float> position;
    /// @brief start1,count1,start2,count2...
    std::vector<size_t> group;
    std::vector<TopoDS_Edge> edges;

    EdgeMesher(double lineDeflection)
        : lineDeflection(lineDeflection)
    {
    }

    /// @param triangulationLocation the triangulation's own location, which is an INPUT of
    /// `BRep_Tool::PolygonOnTriangulation` (it matches the edge's representation by it): asking
    /// with an empty one finds nothing on a located face, and the edge then comes from its curve.
    void generateEdgeMesh(const TopoDS_Edge& edge, const Handle(Poly_Triangulation) & triangulation,
        const TopLoc_Location& triangulationLocation)
    {
        auto start = this->position.size() / 3;

        if (triangulation.IsNull()) {
            pointByGCTangential(edge, this->lineDeflection, this->position);
        } else {
            Handle(Poly_PolygonOnTriangulation) polygon
                = BRep_Tool::PolygonOnTriangulation(edge, triangulation, triangulationLocation);
            if (polygon.IsNull()) {
                pointByGCTangential(edge, this->lineDeflection, this->position);
            } else {
                auto trsf = triangulationLocation.Transformation();
                pointByFaceTriangulation(polygon, triangulation, trsf);
            }
        }

        this->group.push_back(start);
        this->group.push_back(this->position.size() / 3 - start);
    }

    void pointByFaceTriangulation(const Handle(Poly_PolygonOnTriangulation) & polygon,
        const Handle(Poly_Triangulation) & triangulation, const gp_Trsf& transform)
    {
        std::optional<gp_Pnt> prePnt = std::nullopt;
        auto nodeIndex = polygon->Nodes();
        for (auto i = nodeIndex.Lower(); i <= nodeIndex.Upper(); i++) {
            auto pnt = triangulation->Node(nodeIndex[i]).Transformed(transform);
            addPointToPosition(pnt, prePnt, this->position);
        }
    }
};

class FaceMesher {
public:
    std::vector<float> position;
    std::vector<float> normal;
    std::vector<float> uv;
    std::vector<size_t> index;
    /// @brief start1,count1,start2,count2...
    std::vector<size_t> group;
    std::vector<TopoDS_Face> faces;

    void generateFaceMesh(const TopoDS_Face& face, const Handle(Poly_Triangulation) & handlePoly, const gp_Trsf& trsf)
    {
        if (handlePoly.IsNull()) {
            return;
        }

        bool isMirrod = trsf.VectorialPart().Determinant() < 0;
        auto orientation = face.Orientation();
        auto groupStart = this->index.size();
        auto indexStart = this->position.size() / 3;

        this->fillIndex(indexStart, handlePoly, orientation);
        this->fillPosition(trsf, handlePoly);
        this->fillNormal(trsf, face, handlePoly, (orientation == TopAbs_REVERSED) ^ isMirrod);
        this->fillUv(face, handlePoly);

        this->group.push_back(groupStart);
        this->group.push_back(this->index.size() - groupStart);
    }

    void fillPosition(const gp_Trsf& transform, const Handle(Poly_Triangulation) & handlePoly)
    {
        for (int index = 0; index < handlePoly->NbNodes(); index++) {
            auto pnt = handlePoly->Node(index + 1).Transformed(transform);
            this->position.push_back(pnt.X());
            this->position.push_back(pnt.Y());
            this->position.push_back(pnt.Z());
        }
    }

    void fillNormal(const gp_Trsf& transform, const TopoDS_Face& face, const Handle(Poly_Triangulation) & handlePoly,
        bool shouldReverse)
    {
        BRepLib_ToolTriangulatedShape::ComputeNormals(face, handlePoly);
        for (int index = 0; index < handlePoly->NbNodes(); index++) {
            auto normal = handlePoly->Normal(index + 1);
            if (shouldReverse) {
                normal.Reverse();
            }
            normal = normal.Transformed(transform);
            this->normal.push_back(normal.X());
            this->normal.push_back(normal.Y());
            this->normal.push_back(normal.Z());
        }
    }

    void fillIndex(size_t indexStart, const Handle(Poly_Triangulation) & handlePoly,
        const TopAbs_Orientation& orientation)
    {
        for (int index = 0; index < handlePoly->NbTriangles(); index++) {
            auto v1(1), v2(2), v3(3);
            if (orientation == TopAbs_REVERSED) {
                v2 = 3;
                v3 = 2;
            }

            auto triangle = handlePoly->Triangle(index + 1);
            this->index.push_back(triangle.Value(v1) - 1 + indexStart);
            this->index.push_back(triangle.Value(v2) - 1 + indexStart);
            this->index.push_back(triangle.Value(v3) - 1 + indexStart);
        }
    }

    void fillUv(const TopoDS_Face& face, const Handle(Poly_Triangulation) & handlePoly)
    {
        double aUmin, aUmax, aVmin, aVmax, dUmax, dVmax;
        BRepTools::UVBounds(face, aUmin, aUmax, aVmin, aVmax);
        dUmax = (aUmax - aUmin);
        dVmax = (aVmax - aVmin);
        // Triangulation without UV nodes (e.g. an STL-imported face) raises on UVNode,
        // and a zero UV span divides by zero; emit zero UVs for those nodes.
        bool hasUsableUv = handlePoly->HasUVNodes() && dUmax > 0.0 && dVmax > 0.0;
        for (int index = 0; index < handlePoly->NbNodes(); index++) {
            if (hasUsableUv) {
                auto uv = handlePoly->UVNode(index + 1);
                this->uv.push_back((uv.X() - aUmin) / dUmax);
                this->uv.push_back((uv.Y() - aVmin) / dVmax);
            } else {
                this->uv.push_back(0.0f);
                this->uv.push_back(0.0f);
            }
        }
    }
};

class Mesher {
    TopoDS_Shape shape;
    double lineDeflection;

public:
    Mesher(const TopoDS_Shape& shape, double lineDeflection, bool useBoxRatio)
        : shape(shape)
    {
        if (useBoxRatio) {
            this->lineDeflection = boundingBoxRatio(shape, lineDeflection, false);
        } else {
            this->lineDeflection = lineDeflection;
        }
        triangulate(shape, lineDeflection);
    }

private:
    /**
     * A face carrying a loose vertex — one no edge of the face references, embedded e.g. by a
     * boolean whose tool only touched the face at a point — raises inside BRepMesh, and with
     * exception catching disabled that aborts the whole module. Clean shapes mesh in one call
     * as before; once a corrupt face shows up, mesh face by face and skip it: it stays
     * invisible, but its edges still mesh from their curves and everything else survives.
     */
    void triangulate(const TopoDS_Shape& shape, double deflection)
    {
        std::vector<TopoDS_Face> corrupt;
        for (TopExp_Explorer exp(shape, TopAbs_FACE); exp.More(); exp.Next()) {
            if (hasLooseVertex(TopoDS::Face(exp.Current()))) {
                corrupt.push_back(TopoDS::Face(exp.Current()));
            }
        }
        if (corrupt.empty()) {
            BRepMesh_IncrementalMesh mesh(shape, deflection, true, ANGLE_DEFLECTION, true);
            return;
        }
        for (TopExp_Explorer exp(shape, TopAbs_FACE); exp.More(); exp.Next()) {
            const TopoDS_Face& face = TopoDS::Face(exp.Current());
            const auto isCorrupt = [&face](const TopoDS_Face& c) { return face.IsSame(c); };
            if (std::none_of(corrupt.begin(), corrupt.end(), isCorrupt)) {
                BRepMesh_IncrementalMesh mesh(face, deflection, true, ANGLE_DEFLECTION, true);
            }
        }
    }

    static bool hasLooseVertex(const TopoDS_Face& face)
    {
        NCollection_IndexedMap<TopoDS_Shape, TopTools_ShapeMapHasher> wired;
        for (TopExp_Explorer edgeExp(face, TopAbs_EDGE); edgeExp.More(); edgeExp.Next()) {
            for (TopExp_Explorer vertexExp(edgeExp.Current(), TopAbs_VERTEX); vertexExp.More(); vertexExp.Next()) {
                wired.Add(vertexExp.Current());
            }
        }
        for (TopExp_Explorer vertexExp(face, TopAbs_VERTEX); vertexExp.More(); vertexExp.Next()) {
            if (!wired.Contains(vertexExp.Current())) {
                return true;
            }
        }
        return false;
    }

public:
    NumberArray edgesMeshPosition()
    {
        std::vector<float> position;
        NCollection_IndexedMap<TopoDS_Shape, TopTools_ShapeMapHasher> edgeMap;
        TopExp::MapShapes(shape, TopAbs_EDGE, edgeMap);
        for (NCollection_IndexedMap<TopoDS_Shape, TopTools_ShapeMapHasher>::Iterator anIt(edgeMap); anIt.More(); anIt.Next()) {
            TopoDS_Edge edge = TopoDS::Edge(anIt.Value());
            pointByGCTangential(edge, this->lineDeflection, position);
        }

        return NumberArray(val::array(position));
    }

    MeshData mesh()
    {
        auto faceMeshData = meshFaces();
        auto edgeMeshData = meshEdges();

        return MeshData { edgeMeshData, faceMeshData };
    }

    EdgeMeshData meshEdges()
    {
        EdgeMesher mesher(lineDeflection);
        NCollection_IndexedDataMap<TopoDS_Shape, NCollection_List<TopoDS_Shape>, TopTools_ShapeMapHasher> mapEF;
        TopExp::MapShapesAndAncestors(shape, TopAbs_EDGE, TopAbs_FACE, mapEF);
        for (int ie = 1; ie <= mapEF.Extent(); ie++) {
            const TopoDS_Edge& aEdge = TopoDS::Edge(mapEF.FindKey(ie));
            mesher.edges.push_back(aEdge);

            // An edge's polygon lives on the edge, indexed into the triangulation of a face that
            // has a pcurve for it, and asking for it needs that triangulation's own location. Two
            // things were wrong here: an empty location was passed (it is an INPUT of
            // `BRep_Tool::PolygonOnTriangulation`, which matches the edge's representation by it),
            // and one face was trusted to hold the polygon. A miss is silent — the edge is then
            // drawn from its own curve, with other nodes and another tolerance, over the surface
            // it bounds: on an imported 1457-part assembly 806 parts had edges up to 1.5 mm off
            // their faces. The adjacent faces are asked in turn, with each one's location.
            Handle(Poly_Triangulation) edgeTriangulation;
            TopLoc_Location edgeTriangulationLocation;
            for (NCollection_List<TopoDS_Shape>::Iterator anIt(mapEF(ie)); anIt.More(); anIt.Next()) {
                TopLoc_Location location;
                auto triangulation = BRep_Tool::Triangulation(TopoDS::Face(anIt.Value()), location);
                if (triangulation.IsNull()) {
                    continue;
                }
                if (!BRep_Tool::PolygonOnTriangulation(aEdge, triangulation, location).IsNull()) {
                    edgeTriangulation = triangulation;
                    edgeTriangulationLocation = location;
                    break;
                }
            }
            mesher.generateEdgeMesh(aEdge, edgeTriangulation, edgeTriangulationLocation);
        }

        return EdgeMeshData { NumberArray(val::array(mesher.position)), NumberArray(val::array(mesher.group)),
            EdgeArray(val::array(mesher.edges)) };
    }

    FaceMeshData meshFaces()
    {
        FaceMesher mesher;
        NCollection_IndexedMap<TopoDS_Shape, TopTools_ShapeMapHasher> faceMap;
        TopExp::MapShapes(shape, TopAbs_FACE, faceMap);
        for (NCollection_IndexedMap<TopoDS_Shape, TopTools_ShapeMapHasher>::Iterator anIt(faceMap); anIt.More(); anIt.Next()) {
            auto face = TopoDS::Face(anIt.Value());
            TopLoc_Location location;
            auto handlePoly = BRep_Tool::Triangulation(face, location);
            if (!handlePoly.IsNull()) {
                auto trsf = location.Transformation();
                mesher.faces.push_back(face);
                mesher.generateFaceMesh(face, handlePoly, trsf);
            }
        }

        return FaceMeshData { NumberArray(val::array(mesher.position)), NumberArray(val::array(mesher.normal)),
            NumberArray(val::array(mesher.uv)), NumberArray(val::array(mesher.index)),
            NumberArray(val::array(mesher.group)), FaceArray(val::array(mesher.faces)) };
    }
};

EMSCRIPTEN_BINDINGS(Mesher)
{
    class_<Mesher>("Mesher")
        .constructor<TopoDS_Shape, double, bool>()
        .function("mesh", &Mesher::mesh)
        .function("edgesMeshPosition", &Mesher::edgesMeshPosition);

    class_<EdgeMeshData>("EdgeMeshData")
        .property("position", &EdgeMeshData::position)
        .property("group", &EdgeMeshData::group)
        .property("edges", &EdgeMeshData::edges);

    class_<FaceMeshData>("FaceMeshData")
        .property("position", &FaceMeshData::position)
        .property("normal", &FaceMeshData::normal)
        .property("uv", &FaceMeshData::uv)
        .property("index", &FaceMeshData::index)
        .property("group", &FaceMeshData::group)
        .property("faces", &FaceMeshData::faces);

    class_<MeshData>("MeshData")
        .property("edgeMeshData", &MeshData::edgeMeshData)
        .property("faceMeshData", &MeshData::faceMeshData);
}

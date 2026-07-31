/* ------------------------------------------------------------------------------
*
* File: CDiffusionSolver.cpp
*
* Author: Quang Doan
*   (based on code by Marissa Gee)
**
* Description: This is a class for solving the diffusion of a given 
population/density over time and space.
* It works on a initial 2D regular grid and uses a 5 point stencil.
* It assumes equal spacing in the horizontal and vertical directions.
* It allows for different start time, endtime and timestep size.
* The boundary condition is given through either an 2D array or a function.
* The initial condition is given through either an 2D array or a function.
* The solution to the Diffusion is stored in the 3D fPrimary grid containing
information of the location and the time slice.
* The boundary is considered to be the outer perimeter of the grid, contains
a helper function that check whether a point is the interior or boundary.
*
* (See also CDiffusionSolver.hpp)
*
* ==============================================================================
*/

/** ------ Libraries ---------------------------------------------------------*/
#include <cmath>
#include <iostream>
#include <cassert>
#include <Eigen/Sparse>
#include <Eigen/Dense>

/** ------ Project-specific header files -------------------------------------*/
#include "CDiffusionSolver.hpp"
#include "WriteToFile.hpp"

/** ------ Namespaces --------------------------------------------------------*/
using namespace std;
using namespace memory;

/** ============================================================================
  Diffusion Solver Constructor 
==============================================================================*/

/* Array-based constructor */
CDiffusionSolver::CDiffusionSolver(const std::shared_ptr<memory::array2D_t<double>> aInitial,
                                   const std::shared_ptr<memory::array2D_t<double>> aBoundary,
                                   const int aNt, const double aTimeMin, const double aTimeMax,
                                   const int aNx, const double aPhysMin, const double aPhysMax,
                                   const double aKappa)
                                    : fNx(aNx), fNt(aNt), fMinTime(aTimeMin), fMaxTime(aTimeMax),
                                      fMinX(aPhysMin), fMinY(aPhysMin),fMaxX(aPhysMax), fMaxY(aPhysMax),
                                      fKappa(aKappa) {
  
/** initialize properties and allocate arrays. **/
  const int nx = fNx;
  const int ny = fNx;
  const int nt = fNt;
  fKappa = aKappa;
  fH = (fMaxX - fMinX)/(fNx-1);
  fDeltaT = (fMaxTime - fMinTime)/(fNt-1);
  fPrimary = make_shared<array3D_t<double>>(allocateArray3D<double>(nt, nx, ny));
  fBoundary = aBoundary;
  fInitial = aInitial;
}


/* Function-based constructor */
CDiffusionSolver::CDiffusionSolver(const std::function<double(double, double)> aInitial,
                                   const std::function<double(double, double)> aBoundary,
                                   const int aNt, const double aTimeMin, const double aTimeMax,
                                   const int aNx, const double aPhysMin, const double aPhysMax,
                                   const double aKappa)
                                    : fNx(aNx), fNt(aNt), fMinTime(aTimeMin), fMaxTime(aTimeMax),
                                      fMinX(aPhysMin), fMinY(aPhysMin),fMaxX(aPhysMax), fMaxY(aPhysMax),
                                      fKappa(aKappa) {
  
/** initialize properties and allocate arrays. */
  const int nx = fNx;
  const int ny = fNx;
  const int nt = fNt;
  fKappa = aKappa;
  fH = (fMaxX - fMinX)/(nx-1); 
  fDeltaT = (fMaxTime - fMinTime)/(nt-1);
  fBoundary = make_shared<array2D_t<double>>(allocateArray2D<double>(nx, ny));
  fPrimary = make_shared<array3D_t<double>>(allocateArray3D<double>(nt, nx, ny));
  fInitial = make_shared<array2D_t<double>>(allocateArray2D<double>(nx, ny));

/*Input the value for the boundary and the initial array based on the function*/
  for (int i = 0; i < nx; i++) {
    for (int j = 0; j < ny; j++) {
      
      double x = aPhysMin + (double)i / (nx-1) * (aPhysMax - aPhysMin);
      double y = aPhysMin + (double)j / (ny-1) * (aPhysMax - aPhysMin);

      (*fBoundary)[i][j] = aBoundary(x,y);
      (*fInitial)[i][j] = aInitial(x,y);
    }
  }
}


/** ============================================================================
  Main compute functions
==============================================================================*/
void CDiffusionSolver::solveExplicit() {
  // initialize properties
  const int nx = fNx;
  const int ny = fNx;
  const int nt = fNt;
  fH = (fMaxX - fMinX)/(nx-1); 
  fDeltaT = (fMaxTime - fMinTime)/(nt-1);
  initialize(); // Initialize the function
  const double diffusion_factor = fKappa / (fH * fH);
  // Start at 1 to skip the initial time
  for (int k = 1; k < fNt; ++k) {
    // Start at 0 and go to nx/ny to ensure we hit the perimeter cells
    for (int i = 0; i < nx; ++i) {
        for (int j = 0; j < ny; ++j) {
            // This will not break because k-1 is always initialized
            if (!inInterior(i,j)) {
                // We are at the perimeter. Enforce the boundary condition for time step k.
                // AI suggests this change to make sure that all the cells are initialized
                setPrimary((*fBoundary)[i][j], i, j, k);
            } else {
                // We are inside the domain. Compute the diffusion update.
                double center = getPrimary(i,j,k-1);
                double left   = getPrimary(i-1,j,k-1);
                double right  = getPrimary(i+1,j,k-1);
                double up     = getPrimary(i,j+1,k-1);
                double down   = getPrimary(i,j-1,k-1);
                
                // Calculate diffusion rate
                double speed = diffusion_factor * (left + right + up + down - 4.0 * center);
                
                // Calculate and set the current cell's new value
                double value = center + fDeltaT * speed;
                setPrimary(value, i, j, k);
            }
        }
    }
  }
}

//AI Generated for testing
void CDiffusionSolver::solve() {
  const int nx = fNx;
  const int ny = fNx; // Assumed square regular grid
  const int nt = fNt;
  fH = (fMaxX - fMinX) / (nx - 1); 
  fDeltaT = (fMaxTime - fMinTime) / (nt - 1);
  
  initialize(); // Fills k = 0 data
  
  const double diffusion_factor = fKappa / (fH * fH);
  const double r = (fDeltaT * diffusion_factor) / 2.0; 

  // Dimensions of the interior grid space
  const int num_interior_x = nx - 2;
  const int num_interior_y = ny - 2;
  const int N = num_interior_x * num_interior_y; // Size of Matrix A

  // -----------------------------------------------------------------
  // STEP 1: CONSTRUCT THE COEFFICIENT MATRIX A (Constant over all time)
  // -----------------------------------------------------------------
  // We use a triplet list to instantiate a sparse matrix efficiently.
  std::vector<Eigen::Triplet<double>> tripletList;
  tripletList.reserve(N * 5); // Max 5 non-zero entries per row (Pentadiagonal)

  for (int i = 1; i < nx - 1; ++i) {
      for (int j = 1; j < ny - 1; ++j) {
          int m = (i - 1) * num_interior_y + (j - 1); // Flat 1D index
          
          // Diagonal term matching your textbook's (1 + 4r) for 2D
          tripletList.push_back(Eigen::Triplet<double>(m, m, 1.0 + 4.0 * r));

          // Left Neighbor (i-1, j)
          if (i - 1 > 0) {
              int m_left = (i - 2) * num_interior_y + (j - 1);
              tripletList.push_back(Eigen::Triplet<double>(m, m_left, -r));
          }
          // Right Neighbor (i+1, j)
          if (i + 1 < nx - 1) {
              int m_right = i * num_interior_y + (j - 1);
              tripletList.push_back(Eigen::Triplet<double>(m, m_right, -r));
          }
          // Down Neighbor (j-1, i)
          if (j - 1 > 0) {
              int m_down = (i - 1) * num_interior_y + (j - 2);
              tripletList.push_back(Eigen::Triplet<double>(m, m_down, -r));
          }
          // Up Neighbor (j+1, i)
          if (j + 1 < ny - 1) {
              int m_up = (i - 1) * num_interior_y + j;
              tripletList.push_back(Eigen::Triplet<double>(m, m_up, -r));
          }
      }
  }

  Eigen::SparseMatrix<double> A(N, N);
  A.setFromTriplets(tripletList.begin(), tripletList.end());
  A.makeCompressed();

  // -----------------------------------------------------------------
  // STEP 2: PRE-FACTORIZE MATRIX A
  // -----------------------------------------------------------------
  // Since A never changes during the time loop, we only analyze and 
  // factorize it ONCE. This makes the time loop execution incredibly fast.
  Eigen::SparseLU<Eigen::SparseMatrix<double>> solver;
  solver.compute(A);
  if(solver.info() != Eigen::Success) {
      std::cerr << "Error: Matrix factorization failed!" << std::endl;
      return;
  }

  // -----------------------------------------------------------------
  // STEP 3: TIME-STEPPING LOOP
  // -----------------------------------------------------------------
  for (int k = 1; k < nt; ++k) {
      
      // Enforce physical boundary values explicitly on perimeter cells for frame k
      for (int i = 0; i < nx; ++i) {
          for (int j = 0; j < ny; ++j) {
              if (!inInterior(i, j)) {
                  setPrimary((*fBoundary)[i][j], i, j, k);
              }
          }
      }

      // Create Right-Hand Side Vector b
      Eigen::VectorXd b(N);

      // Populate Vector b with known histories (step k-1) and physical boundaries
      for (int i = 1; i < nx - 1; ++i) {
          for (int j = 1; j < ny - 1; ++j) {
              int m = (i - 1) * num_interior_y + (j - 1);

              double center_old = getPrimary(i, j, k-1);
              double left_old   = getPrimary(i-1, j, k-1);
              double right_old  = getPrimary(i+1, j, k-1);
              double up_old     = getPrimary(i, j+1, k-1);
              double down_old   = getPrimary(i, j-1, k-1);

              // Explicit part of Crank-Nicolson from the previous time step
              double laplacian_old = left_old + right_old + up_old + down_old - 4.0 * center_old;
              b(m) = center_old + r * laplacian_old;

              // If a neighbor is an actual boundary element, incorporate its value into vector b
              if (i - 1 == 0)      b(m) += r * getBoundary(i-1,j);
              if (i + 1 == nx - 1) b(m) += r * getBoundary(i+1,j);
              if (j - 1 == 0)      b(m) += r * getBoundary(i,j-1);
              if (j + 1 == ny - 1) b(m) += r * getBoundary(i,j+1);
          }
      }

      // -----------------------------------------------------------------
      // STEP 4: DIRECT SOLVE
      // -----------------------------------------------------------------
      // Solves A * x = b instantly using the pre-factored matrices.
      Eigen::VectorXd x = solver.solve(b);

      // Map the exact vector solution values back into our 3D grid layout
      for (int i = 1; i < nx - 1; ++i) {
          for (int j = 1; j < ny - 1; ++j) {
              int m = (i - 1) * num_interior_y + (j - 1);
              setPrimary(x(m), i, j, k);
          }
      }
  }
}

/** ============================================================================
  Write to file functions
==============================================================================*/
void CDiffusionSolver::writeToFile(const std::string aFilename) {
  /** Grid sizes */
  std::vector<int> grid_sizes = {fNx};
  io::writeVectorToFile<int>(aFilename + "_GridSizes", grid_sizes);
  std::vector<int> time_steps = {fNt};
  io::writeVectorToFile<int>(aFilename + "_TimeSteps", time_steps);
  std::vector<double> step_sizes = {fH};
  io::writeVectorToFile<double>(aFilename + "_StepSizes", step_sizes);
  std::vector<double> time_sizes = {fDeltaT};
  io::writeVectorToFile<double>(aFilename + "_TimeSizes", time_sizes);
  io::writeToFile2D<double>(aFilename + "_Boundary", (*fBoundary));
  io::writeToFile3D<double>(aFilename + "_Solution", (*fPrimary)); 
}

/** ============================================================================
  Helper functions
==============================================================================*/
/*initialize the 2D array at time = 0*/
void CDiffusionSolver::initialize() {
    const int nx = fNx;
    const int ny = fNx;
    for (int i = 0; i < nx; ++i) {
        for (int j = 0; j < ny; ++j) {
            if (CDiffusionSolver::inInterior(i,j)){
                setPrimary((*fInitial)[i][j],i,j,0);
            }
            else{
                setPrimary((*fBoundary)[i][j],i,j,0);
            }
        }
    }
}



